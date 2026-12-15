// @vitest-environment happy-dom
// Settings › Bot for a member and for an admin: a bot's rules (who merges and how, Ask me before it acts, its card) and
// deleting it are an admin's, so a member sees the rules off with "Only admins can change this." and no Delete; an
// admin changes them.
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
  settings: () => ({ ...SETTINGS, ownMachinesOnly: false, worktrees: { dir: "/home/w/.fleetd/worktrees", worktrees: [] }, mergeRules: { itself: ["docs"], person: [] } }),
});
async function render(as: HubRole | null, merges: "people" | "fleetd" = "people") {
  role = as;
  await page.render(projectSnapshot({ merges }, 1, AT), "rules");
}

const section = (name: string) => document.querySelector(`section[aria-label="${name}"]`);
const buttons = (group: string) => [...(document.querySelector(`[role="group"][aria-label="${group}"]`)?.querySelectorAll("button") ?? [])];
const find = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);

it("a member sees the bot's rules off, with one line saying only admins change them", async () => {
  await render("member");
  expect(section("Rules")?.textContent).toContain("Only admins can change this.");
  expect(buttons("Who merges").length).toBeGreaterThan(0);
  expect(buttons("Who merges").every((b) => b.disabled)).toBe(true);
  // How it merges is fleetd's to choose only while fleetd merges; here people do.
  expect(document.body.textContent).not.toContain("How it merges");
  expect(buttons("Ask me before it acts").length).toBe(3);
  expect(buttons("Ask me before it acts").every((b) => b.disabled)).toBe(true);
  expect(section("Payments")?.textContent).toContain("No card: the lead can't pay at a checkout. Only admins can change this.");
  expect(find("Pick a card…")).toBeUndefined();
});

it("lets a member archive but not delete the bot from General", async () => {
  role = "member";
  await page.render(projectSnapshot({}, 1, AT));
  expect(find("Delete bot…")).toBeUndefined();
  expect(section("Models & limits")?.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
  // The rest of the bot stays theirs: archiving it, for one.
  expect(find("Archive bot")?.disabled).toBe(false);
});

it("shows them off until the workspace says who this person is, so a member never sees them flash on", async () => {
  await render(null);
  expect(section("Rules")?.textContent).toContain("Only admins can change this.");
  expect(buttons("Who merges").every((b) => b.disabled)).toBe(true);
});

it("keeps Delete hidden in General until the workspace has answered", async () => {
  role = null;
  await page.render(projectSnapshot({}, 1, AT));
  expect(find("Delete bot…")).toBeUndefined();
});

it("shows How it merges under Who merges while fleetd merges, an admin's to change", async () => {
  await render("admin", "fleetd");
  expect(buttons("How it merges").length).toBe(2);
  expect(buttons("How it merges").every((b) => !b.disabled)).toBe(true);
});
