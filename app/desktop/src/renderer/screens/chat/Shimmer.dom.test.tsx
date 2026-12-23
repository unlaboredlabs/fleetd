// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { domRoot } from "../dom.test-util";
import { Shimmer } from "./Shimmer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EVERY = 2700;
const row = domRoot();
const lights: { startTime: number | null; cancel: () => void }[] = [];
let width = 54;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  lights.length = 0;
  width = 54;
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => width);
  Element.prototype.animate = () => {
    const light = { startTime: null, cancel: vi.fn() };
    lights.push(light);
    return light as unknown as Animation;
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("brings new words in under the same light, and rests once it is past them", async () => {
  await pass(EVERY - (performance.now() % EVERY) + 200);
  await row.render(<Shimmer key="a">Thinking</Shimmer>);
  await row.render(<Shimmer key="b">Editing</Shimmer>);
  expect(lights).toHaveLength(2);
  expect(lights[1]?.startTime).toBe(lights[0]?.startTime);
  expect((lights[1]?.startTime ?? -1) % EVERY).toBe(0);
  await pass(1500);
  expect(lights[1]?.cancel).toHaveBeenCalled();
  await pass(EVERY);
  expect(lights).toHaveLength(3);
});

it("stops a line's lights where the next comes while someone types, however long the line", async () => {
  // Always under a light: the next comes in before the last has left.
  width = 414;
  await pass(EVERY - (performance.now() % EVERY) + 200);
  await row.render(<Shimmer>Editing validateApplicationConfigurationBeforeLaunch.ts</Shimmer>);
  await pass(EVERY);
  expect(lights).toHaveLength(1);
  expect(lights[0]?.cancel).not.toHaveBeenCalled();
  const type = async (times: number) => {
    for (let i = 0; i < times; i++) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      await pass(300);
    }
  };
  await type(10);
  expect(lights[0]?.cancel).toHaveBeenCalled();
  await type(10);
  expect(lights).toHaveLength(1);
  await pass(EVERY * 2);
  expect(lights).toHaveLength(2);
});

it("starts no light while someone types, nor where the veil isn't shown", async () => {
  await pass(EVERY - (performance.now() % EVERY) + 200);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
  await row.render(<Shimmer>Thinking</Shimmer>);
  expect(lights).toHaveLength(0);
  await pass(EVERY);
  expect(lights).toHaveLength(1);
  width = 0;
  await row.render(<Shimmer key="hidden">Thinking</Shimmer>);
  await pass(EVERY * 2);
  expect(lights).toHaveLength(1);
});
