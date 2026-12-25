import { expect, it } from "vitest";
import type { Automation, ChatMessage, OrderCard, ProjectChatState, ProjectRepo, TodoItem } from "./contracts";
import { onlyHello, withoutCode } from "./simpleBot";
import { questionWords, requestsForMe, upcoming, workList } from "./simplePanel";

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

it("lists each job once: a to-do that is an open order's speaks for it, one it is on is in progress", () => {
  const item = (id: number, state: TodoItem["state"], text: string, link?: TodoItem["link"]): TodoItem => ({ id, state, text, updatedAt: AT, ...(link ? { link } : {}) });
  const order = (workstreamId: string, title: string, more: Partial<OrderCard> = {}) => ({ workstreamId, title, lanes: [], prs: [], state: "open", ...more }) as unknown as OrderCard;
  const texts = (list: ReturnType<typeof workList>) => ({ working: list.working.map((x) => x.text), todo: list.todo.map((x) => x.text) });
  const orders = [order("W1", "Pressing Download on the page never says when it is blocked"), order("W2", "Compare caterers"), order("W3", "Fix sign-in", { lanes: [{ taskId: "T7" }] as never })];
  expect(texts(workList(orders, [
    item(1, "doing", "Clear message when Download is blocked", { workstreamId: "W1" }),
    item(2, "todo", "Connect a repo and pick one small fix"),
    item(3, "todo", "Sign-in works again", { taskId: "T7" }),
    item(4, "doing", "Answer the caterer"),
    item(5, "done", "Compare caterers"),
  ]))).toEqual({
    working: ["Clear message when Download is blocked", "Sign-in works again", "Answer the caterer", "Compare caterers"],
    todo: ["Connect a repo and pick one small fix"],
  });
  expect(texts(workList([order("W2", "Compare caterers")], [item(1, "todo", "Compare caterers.")]))).toEqual({ working: ["Compare caterers."], todo: [] });
  expect(texts(workList([], undefined))).toEqual({ working: [], todo: [] });
  // The to-do that speaks for an order has that order's agents too, so it says what they do.
  const lanes = [{ taskId: "T7" }];
  expect(workList([order("W3", "Fix sign-in", { lanes } as never)], [item(3, "todo", "Sign-in works again", { taskId: "T7" })]).working).toEqual([{ id: "3", text: "Sign-in works again", lanes }]);
});

it("asks in the panel only what the bubble asks, in plain words", () => {
  expect(questionWords("I can't look at it yet: either the App has no access to `acme/shop`, or the name is slightly off. Is that the exact name?")).toBe("Is that the exact name?");
  expect(questionWords("Before I start:\n1. Which **shop** is it?\n2. Which day suits you?\n\nThen I'll book it.")).toBe("Which shop is it? Which day suits you?");
  expect(questionWords("Tell me which shop to use.")).toBe("Tell me which shop to use.");
  expect(questionWords(`${"The page saves a file on every browser I tried. ".repeat(4)}Send me the key for v1.2 of the shop.`)).toBe("Send me the key for v1.2 of the shop.");
  const text = "Two shops have it. Which one should I use?";
  const message = { messageId: "M1", seq: 2, author: "lead", state: "final", text, parts: [{ start: 0, end: text.length, reply: "ask" }] } as unknown as ChatMessage;
  const [line] = requestsForMe({ needsYou: true } as ProjectChatState, [message], "me", false, [message]);
  expect(line).toMatchObject({ title: "Which one should I use?", quote: text });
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
