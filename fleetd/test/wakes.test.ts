import { expect, test } from "bun:test";
import { isoMs } from "../src/hub/store/time.ts";
import { nextCron, parseAt, parseCron } from "../src/hub/wakes/schedule.ts";

const NY = "America/New_York";
const LONDON = "Europe/London";
const at = (s: string) => Date.parse(s);

function firings(cron: string, tz: string, from: string, n: number): (string | undefined)[] {
  const c = parseCron(cron);
  const out: (string | undefined)[] = [];
  let after = at(from);
  for (let i = 0; i < n; i++) {
    const next = nextCron(c, after, tz);
    out.push(next === undefined ? undefined : isoMs(next));
    if (next === undefined) break;
    after = next;
  }
  return out;
}

test("parse_at: absolute and wall clock", () => {
  expect(isoMs(parseAt("2026-10-18T09:00:00Z", NY))).toBe("2026-10-18T09:00:00.000Z");
  expect(isoMs(parseAt("2026-10-18T09:00:00+02:00", NY))).toBe("2026-10-18T07:00:00.000Z");
  expect(isoMs(parseAt("2026-10-18T09:00", LONDON))).toBe("2026-10-18T08:00:00.000Z");
  expect(isoMs(parseAt("2026-12-18T09:00", LONDON))).toBe("2026-12-18T09:00:00.000Z");
  for (const bad of ["tomorrow 9am", "2026-02-30T09:00", "2026-02-10T24:00"]) expect(() => parseAt(bad, NY)).toThrow();
});

test("cron parsing", () => {
  const c = parseCron("0,30 9-17/4 * jan-mar mon-fri");
  expect(c.minutes).toEqual([0, 30]);
  expect(c.hours).toEqual([9, 13, 17]);
  expect([...c.months]).toEqual([1, 2, 3]);
  expect(parseCron("@hourly").minutes).toEqual([0]);
  expect(parseCron("5/20 * * * *").minutes).toEqual([5, 25, 45]);
  expect(() => parseCron("* * * *")).toThrow(/5 fields/);
  expect(() => parseCron("* * * * 1-")).toThrow();
  expect(() => parseCron("*/0 * * * *")).toThrow(/step/);
  expect(() => parseCron("0 0 5-1 * *")).toThrow(/backwards/);
});

test("cron jobs keep local time across DST", () => {
  expect(firings("0 9 * * 1-5", NY, "2026-03-05T15:00:00Z", 3)).toEqual([
    "2026-03-06T14:00:00.000Z",
    "2026-03-09T13:00:00.000Z",
    "2026-03-10T13:00:00.000Z",
  ]);
  expect(firings("30 2 * * *", NY, "2026-03-07T12:00:00Z", 3)).toEqual([
    "2026-03-08T07:30:00.000Z",
    "2026-03-09T06:30:00.000Z",
    "2026-03-10T06:30:00.000Z",
  ]);
  expect(firings("30 1 * * *", NY, "2026-10-31T12:00:00Z", 2)).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]);
  expect(firings("0 * * * *", LONDON, "2026-10-24T23:30:00Z", 3)).toEqual([
    "2026-10-25T00:00:00.000Z",
    "2026-10-25T02:00:00.000Z",
    "2026-10-25T03:00:00.000Z",
  ]);
  expect(firings("0 12 13 * 5", "UTC", "2026-11-01T00:00:00Z", 3)).toEqual([
    "2026-11-06T12:00:00.000Z",
    "2026-11-13T12:00:00.000Z",
    "2026-11-20T12:00:00.000Z",
  ]);
  expect(firings("0 0 29 2 *", "UTC", "2026-10-17T00:00:00Z", 1)).toEqual(["2028-02-29T00:00:00.000Z"]);
  expect(nextCron(parseCron("0 0 30 2 *"), at("2026-10-17T00:00:00Z"), "UTC")).toBeUndefined();
  expect(firings("0 9 * * *", "UTC", "2026-10-17T09:00:00Z", 1)).toEqual(["2026-10-18T09:00:00.000Z"]);
});
