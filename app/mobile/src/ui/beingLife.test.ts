// The bots hold their first pose until the app's first screen is up: each drawing of one is rastered on iOS's main
// thread (a lit one's glow through Core Image), which as the app starts is drawing that screen.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
const { appShown, bringToLife } = await import("./beingLife");

const bot = (runs: boolean[]) =>
  bringToLife({
    solo: false,
    idle: () => false,
    calm: () => false,
    visible: () => Promise.resolve(true),
    moment: () => undefined,
    run: (on) => runs.push(on),
  });

describe("a bot's life as the app starts", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("stays still on screen until the first screen is shown, then moves", async () => {
    const runs: boolean[] = [];
    const life = bot(runs);
    await vi.advanceTimersByTimeAsync(2500);
    expect(runs).toEqual([]);
    appShown();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toEqual([true]);
    life.release();
    expect(runs).toEqual([true, false]);
  });

  it("moves as it comes on screen once the app is shown", async () => {
    const runs: boolean[] = [];
    const life = bot(runs);
    await vi.advanceTimersByTimeAsync(60);
    expect(runs).toEqual([true]);
    life.release();
  });
});

it("the app says its first screen is up as the splash goes", () => {
  const app = readFileSync(join(import.meta.dirname, "..", "..", "App.tsx"), "utf8");
  const first = app.slice(app.indexOf("const firstScreen = "), app.indexOf("setTimeout(firstScreen"));
  expect(first).toMatch(/SplashScreen\.hide\(\);[\s\S]*appShown\(\);/u);
});

it("a bot glows only once the first screen is up", () => {
  const being = readFileSync(join(import.meta.dirname, "Being.tsx"), "utf8");
  expect(being).toMatch(/const shown = useAppShown\(\);\s*const glow = glowDrawn\(Platform\.OS, first\.glow && lit && shown, p\.glowA\);/u);
});
