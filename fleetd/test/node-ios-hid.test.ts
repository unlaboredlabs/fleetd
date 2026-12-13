// A person's input on an iOS simulator sent straight into it (node/device/ios/hid.ts, and screen.ts's Hands and
// Shooter choosing that way): the commands fleetd-frames is told, and agent-device taking only what can't go straight.
// No simulator here: fleetd-frames and agent-device are stand-ins. bench/screens/ios-input.ts measures the real one.
import { expect, test } from "bun:test";
import { Gestures, Hands, NO_SESSION, type Ran, type Runner } from "../src/node/device/ios/screen.ts";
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

test("an early finger keeps its tap, hold and swipe timing even if HID connects mid-gesture", async () => {
  for (const delay of [0, 1400]) {
    for (const [times, gesture] of [
      [[0, 80], "press"],
      [[0, 720], "longpress"],
      [[0, 1500], "longpress"],
      [[0, 100, 230, 400], "swipe"],
    ] as const) {
      let now = 0;
      const ready = Promise.withResolvers<void>();
      const received: number[] = [];
      const recognizer = new Gestures(3);
      const actions: string[] = [];
      const tell = (command: Command) => {
        const [, action, horizontal, vertical] = command.split(" ");
        if (action !== "down" && action !== "move" && action !== "up") throw new Error(command);
        received.push(now);
        const words = recognizer.feed(touch(action, Number(horizontal), Number(vertical)), now);
        if (words) actions.push(words[0]!);
      };
      const clock = {
        now: () => now,
        sleep: async (ms: number) => {
          if (!delay) throw new Error("a ready finger waited");
          if (now < delay) return ready.promise;
          now += ms;
        },
      };
      const hands = new Hands(runner, 3, undefined, agentDevice().run, () => (now >= delay ? { screen, tell } : undefined), () => now < delay, clock);
      const connect = async () => {
        now = delay;
        ready.resolve();
        await hands.idle();
      };
      for (const [index, at] of times.entries()) {
        if (now < delay && at >= delay) await connect();
        now = at;
        hands.send(touch(index === 0 ? "down" : index === times.length - 1 ? "up" : "move", 603, times.length > 2 ? 1400 - at : 957));
        if (!delay) expect(received).toHaveLength(index + 1);
      }
      if (now < delay) await connect();
      await hands.idle();
      expect(received).toEqual(times.map((at) => at + delay));
      expect(actions).toEqual([gesture]);
    }
  }
});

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

test("handback before the first delayed move cancels the contact instead of tapping its starting point", async () => {
  const { to, said } = told();
  const ready = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  const moving = Promise.withResolvers<void>();
  let now = 0;
  const clock = {
    now: () => now,
    sleep: () => {
      if (now < 1400) return ready.promise;
      paused.resolve();
      return moving.promise;
    },
  };
  const hands = new Hands(runner, 3, undefined, agentDevice().run, () => (now >= 1400 ? to : undefined), () => now < 1400, clock);
  hands.send(touch("down", 603, 1500));
  now = 120;
  hands.send(touch("move", 603, 1300));
  now = 300;
  hands.send(touch("up", 603, 900));
  now = 1400;
  ready.resolve();
  await paused.promise;
  now = 1460;
  hands.release();
  await hands.idle();
  moving.resolve();
  expect(said).toEqual(["touch down 603 1500 0", "touch cancel 603 1500 0"]);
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

test("queued taps and interleaved Backspace keep their timing without delaying a fresh tap", async () => {
  const ready = Promise.withResolvers<void>();
  const received: number[] = [];
  let now = 0;
  const to = { screen, tell: () => received.push(now) };
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      if (now < 1400) return ready.promise;
      now += ms;
    },
  };
  const hands = new Hands(runner, 3, undefined, agentDevice().run, () => (now >= 1400 ? to : undefined), () => now < 1400, clock);
  hands.send(touch("down", 603, 957));
  now = 80;
  hands.send(touch("up", 603, 957));
  now = 1200;
  hands.send({ kind: "key", key: "Backspace", down: true, modifiers: 0 });
  now = 1240;
  hands.send(touch("down", 603, 957));
  now = 1280;
  hands.send({ kind: "key", key: "Backspace", down: false, modifiers: 0 });
  now = 1320;
  hands.send(touch("up", 603, 957));
  now = 1400;
  ready.resolve();
  await hands.idle();
  now = 3000;
  hands.send(touch("down", 603, 957));
  expect(received).toEqual([1400, 1480, 2600, 2640, 2680, 2720, 3000]);
});

test("an in-flight fallback is logged but never retried across handback", async () => {
  const pending = Promise.withResolvers<Ran>();
  const calls: string[] = [];
  const logged: string[] = [];
  const hands = new Hands(runner, 3, (args) => logged.push(args.join(" ")), (_runner, args) => {
    calls.push(args.join(" "));
    return pending.promise;
  });
  hands.send({ kind: "text", text: "a" });
  hands.release();
  pending.resolve({ ok: false, said: NO_SESSION, ms: 10 });
  await hands.idle();
  expect(calls).toEqual(["type -- a"]);
  expect(logged).toEqual(calls);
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
