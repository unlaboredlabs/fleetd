// @vitest-environment happy-dom
// Settings › Bot for a member and for an admin: a bot's safety settings (who merges and how, approvals, its card,
// deleting it) are an admin's, so a member sees them off with "Only admins can change this."; an admin changes them.
import { expect, it, vi } from "vitest";
import type { HubRole } from "../../../shared/contracts";
import { projectPage, projectSnapshot, SETTINGS } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-11-26T10:00:00.000Z";

/** `role` null: the workspace hasn't said yet who this app's person is (hub_info still on its way). */
let role: HubRole | null = null;
const page = projectPage({
  answer: (tool) => {
    if (tool === "hub_info" && role === null) return new Promise(() => undefined);
    if (tool === "hub_info") {
      return Promise.resolve({ ok: true, output: { admin: role !== "member", me: { personId: "p-bea", name: "Bea", role, createdAt: AT } } });
    }
    if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [], userServers: true } });
    return undefined;
  },
  settings: () => ({ ...SETTINGS, worktrees: { dir: "/home/w/.fleetd/worktrees", worktrees: [] }, mergeRules: { itself: ["docs"], person: [] } }),
});
async function render(as: HubRole | null) {
  role = as;
  await page.render(projectSnapshot({ merges: "people" }, 1, AT));
}

const section = (name: string) => document.querySelector(`section[aria-label="${name}"]`);
const buttons = (group: string) => [...(document.querySelector(`[role="group"][aria-label="${group}"]`)?.querySelectorAll("button") ?? [])];
const radios = () => [...(document.querySelector('[aria-label="Approval mode"]')?.querySelectorAll('[role="radio"]') ?? [])];
const find = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);

it("a member sees the bot's safety settings off, with one line saying only admins change them", async () => {
  await render("member");
  expect(section("Safety")?.textContent).toContain("Only admins can change this.");
  expect(buttons("Who merges").length).toBeGreaterThan(0);
  expect(buttons("Who merges").every((b) => b.disabled)).toBe(true);
  expect(buttons("How it merges").every((b) => b.disabled)).toBe(true);
  expect(find("Rules")).toBeUndefined();
  expect(radios().length).toBeGreaterThan(0);
  expect(radios().every((r) => r.hasAttribute("data-disabled") || r.getAttribute("aria-disabled") === "true" || (r as HTMLButtonElement).disabled)).toBe(true);
  expect(section("Payments")?.textContent).toContain("No card: the lead can't pay at a checkout. Only admins can change this.");
  expect(find("Pick a card…")).toBeUndefined();
  expect(section("Delete bot")?.textContent).toContain("Only admins can change this.");
  expect(find("Delete bot…")).toBeUndefined();
  // The rest of the bot stays theirs: archiving it, for one.
  expect(find("Archive")?.disabled).toBe(false);
});

it("an admin changes them, with no such line", async () => {
  await render("admin");
  expect(document.body.textContent).not.toContain("Only admins can change this.");
  expect(buttons("Who merges").every((b) => !b.disabled)).toBe(true);
  expect(find("Rules")).toBeDefined();
  expect(find("Pick a card…")?.disabled).toBe(false);
  expect(find("Delete bot…")?.disabled).toBe(false);
});

it("shows them off until the workspace says who this person is, so a member never sees them flash on", async () => {
  await render(null);
  expect(section("Safety")?.textContent).toContain("Only admins can change this.");
  expect(buttons("Who merges").every((b) => b.disabled)).toBe(true);
  expect(find("Delete bot…")).toBeUndefined();
});
