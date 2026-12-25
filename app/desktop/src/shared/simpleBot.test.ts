import { expect, it } from "vitest";
import type { Automation, ProjectRepo, TodoItem } from "./contracts";
import { onlyHello, withoutCode } from "./simpleBot";
import { openTodos, requestsForMe, upcoming } from "./simplePanel";

const AT = "2026-12-20T10:00:00.000Z";
const ref = { machineId: "devbox", projectId: "p1" };
const folder: ProjectRepo = { repoId: "R0", name: "notes", checkout: ref };
const shop: ProjectRepo = { repoId: "R1", name: "shop", checkout: ref, repoKey: "github.com/acme/shop" };

it("is without code only in Simple view and with no repo but its own folder", () => {
  expect(withoutCode({ simpleMode: true, repos: [folder] })).toBe(true);
  expect(withoutCode({ simpleMode: true })).toBe(true);
  expect(withoutCode({ simpleMode: true, repos: [folder, shop] })).toBe(false);
  expect(withoutCode({ simpleMode: false, repos: [folder] })).toBe(false);
  expect(withoutCode(undefined)).toBe(false);
});

it("keeps the starter questions under a hello until a person writes or it asks for more than what to do", () => {
  const hello = { author: "lead", text: "Hi, I'm Cookbook. What would you like to do first?" };
  const list = { author: "lead", text: "Before I start:\n1. Which shop is it?\n2. Which day suits you?" };
  const ask = { author: "lead", text: "Which one?", message: { parts: [{ part: 0, start: 0, end: 5, block: { kind: "ask", question: "Which one?", options: ["A", "B"] } }] } };
  expect(onlyHello([hello] as never)).toBe(true);
  expect(onlyHello([hello, list] as never)).toBe(false);
  expect(onlyHello([hello, ask] as never)).toBe(false);
  expect(onlyHello([hello, { author: "human", text: "Hi" }] as never)).toBe(false);
});

it("lists what is open on the to-do list, what it is on first", () => {
  const item = (id: number, state: TodoItem["state"]): TodoItem => ({ id, state, text: `Item ${String(id)}`, updatedAt: AT });
  expect(openTodos([item(1, "todo"), item(2, "done"), item(3, "doing"), item(4, "todo")]).map((i) => i.id)).toEqual([3, 1, 4]);
  expect(openTodos(undefined)).toEqual([]);
});

it("shows a daily check it promised under Coming up, and not the watchers of a repo's CI and deployments", () => {
  const next = "2026-12-21T08:00:00.000Z";
  const entry = (automationId: string, more: Partial<Automation>): Automation => ({ automationId, projectRef: ref, name: automationId, paused: false, nextRunAt: next, ...more }) as Automation;
  const watch = (kind: string) => ({ watch: { kind, every: "day" } }) as Partial<Automation>;
  const shown = upcoming([entry("prices", watch("other")), entry("checkin", watch("checkin")), entry("ci", watch("main_ci")), entry("deploys", watch("deploys")), entry("off", { ...watch("other"), paused: true })], Date.parse(AT));
  expect(shown.map((x) => [x.entry.automationId, x.repeats])).toEqual([["prices", true], ["checkin", true]]);
});

it("shows the schedule's time zone beside its own wall-clock time only when it differs from the device's zone, including DST", () => {
  const mk = (automationId: string, tz: string, nextRunAt: string): Automation =>
    ({ automationId, projectRef: ref, name: automationId, paused: false, schedule: { cron: "0 9 * * *", tz }, nextRunAt }) as Automation;
  // Winter CET (UTC+1): 09:00 Europe/Amsterdam = 08:00Z.
  const winter = mk("winter", "Europe/Amsterdam", "2026-12-21T08:00:00.000Z");
  const sameZone = upcoming([winter], Date.parse("2026-12-20T10:00:00.000Z"), "Europe/Amsterdam")[0];
  expect(sameZone?.zone).toBeUndefined();
  const otherZone = upcoming([winter], Date.parse("2026-12-20T10:00:00.000Z"), "UTC")[0];
  expect(otherZone?.zone).toBe("Europe/Amsterdam");
  expect(otherZone?.time).toMatch(/9:00/);
  expect(otherZone?.day).toBe("Tomorrow");

  // Summer CEST (UTC+2): 09:00 Europe/Amsterdam = 07:00Z. Still shows 9:00 with Europe/Amsterdam from UTC.
  const summer = mk("summer", "Europe/Amsterdam", "2026-07-06T07:00:00.000Z");
  const summerOther = upcoming([summer], Date.parse("2026-07-05T10:00:00.000Z"), "UTC")[0];
  expect(summerOther?.zone).toBe("Europe/Amsterdam");
  expect(summerOther?.time).toMatch(/9:00/);
  expect(summerOther?.day).toBe("Tomorrow");

  // Year rollover across zones: 2026-12-31 23:30Z is already 2027-01-01 00:30 in Europe/Amsterdam, so a 09:00 Jan 1 reminder is Today there.
  const newYear = mk("newyear", "Europe/Amsterdam", "2027-01-01T08:00:00.000Z");
  const nyInUtc = upcoming([newYear], Date.parse("2026-12-31T23:30:00.000Z"), "UTC")[0];
  expect(nyInUtc?.zone).toBe("Europe/Amsterdam");
  expect(nyInUtc?.day).toBe("Today");
  const nyTomorrow = upcoming([newYear], Date.parse("2026-12-31T22:30:00.000Z"), "UTC")[0];
  expect(nyTomorrow?.day).toBe("Tomorrow");
});

it("keeps the repository a bot asks GitHub for under Needs you", () => {
  const block = { v: 1, kind: "ask", connect: "github", repo: "acme/web", question: "To fix the build" };
  const message = { messageId: "m4", projectRef: ref, seq: 4, author: "lead", text: "ask", attachments: [], createdAt: AT, state: "final", parts: [{ start: 0, end: 3, block }] };
  const state = { projectRef: ref, needsYou: true, leadWorking: false, lastSeq: 4 };
  expect(requestsForMe(state as never, [message] as never, "p1", true, undefined)).toMatchObject([{ id: "m4", title: "To fix the build", connect: { connect: "github", repo: "acme/web" } }]);
});
