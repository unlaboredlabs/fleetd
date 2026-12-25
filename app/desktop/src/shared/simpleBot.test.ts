import { expect, it } from "vitest";
import type { Automation, ProjectRepo, TodoItem } from "./contracts";
import { openTodos, upcoming, withoutCode } from "./simpleBot";
import { onlyHello } from "./simpleChat";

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
