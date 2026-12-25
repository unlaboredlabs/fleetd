import { afterEach, expect, it, vi } from "vitest";
import { clock, followClock } from "../shared/clock";

const system = vi.hoisted(() => ({ locale: "en-US", set: new Set<string>() }));
vi.mock("electron", () => ({
  app: { getSystemLocale: () => system.locale },
  systemPreferences: { getUserDefault: (key: string) => system.set.has(key) },
}));
const { hoursArgument, systemHours24 } = await import("./clock");

const platform = process.platform;
const on = (p: NodeJS.Platform, locale: string, ...set: string[]) => {
  Object.defineProperty(process, "platform", { value: p });
  system.locale = locale;
  system.set = new Set(set);
  return systemHours24();
};
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  followClock(null);
});

it("reads the Mac's own switch, and its region's clock where that is untouched", () => {
  expect(on("darwin", "en-US")).toBe(false);
  expect(on("darwin", "en-US", "AppleICUForce24HourTime")).toBe(true);
  expect(on("darwin", "de-DE")).toBe(true);
  expect(on("darwin", "de-DE", "AppleICUForce12HourTime")).toBe(false);
  // A region other than the language's own, a first day of the week, a calendar: macOS adds them after an @.
  expect(["en-US@rg=dezzzz", "en-US@fw=mon;rg=gbzzzz", "en-GB@fw=mon", "de-DE@calendar=gregorian", "en-RU", "de-DE@rg=uszzzz", "en-US@fw=mon"].map((l) => on("darwin", l)))
    .toEqual([true, true, true, true, true, false, false]);
  expect(on("linux", "en-GB")).toBe(true);
  expect(on("linux", "not a locale")).toBeNull();
  expect(hoursArgument()).toEqual([]);
});

it("says every time that way, in a page whose own locale is American English", () => {
  const at = new Date(2026, 11, 24, 19, 57);
  followClock(on("darwin", "en-US", "AppleICUForce24HourTime"));
  expect([clock(at), clock(new Date(2026, 11, 24, 0, 5))]).toEqual(["19:57", "00:05"]);
  followClock(on("darwin", "en-US"));
  expect(clock(at)).toMatch(/^7:57.PM$/iu);
});
