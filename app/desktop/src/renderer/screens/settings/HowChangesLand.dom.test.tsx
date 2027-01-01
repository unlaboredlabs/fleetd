// @vitest-environment happy-dom
// "How changes land" in a bot's Rules & access settings: hidden on older servers with no `landing`, one row per repo
// with the two choices, server notes and shared-repo line, greyed out with its reason and link when the server says
// so, and rolls back with an error if saving fails.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { RepoLanding } from "../../../shared/contracts";
import { click } from "../dom.test-util";
import { projectPage, projectSnapshot, SETTINGS } from "./projectPage.test-util";
import { searchSettings } from "./search";

let landing: RepoLanding[] | undefined;
let failSave: string | undefined;
let opened: string[];

const page = projectPage({
  before: () => {
    landing = undefined;
    failSave = undefined;
    opened = [];
    vi.stubGlobal("fleetd", {
      platform: "linux",
      openExternal: (url: string) => {
        opened.push(url);
        return Promise.resolve({ ok: true });
      },
    });
  },
  answer: (tool, input) => {
    if (tool === "hub_info") {
      return Promise.resolve({ ok: true, output: { admin: true, me: { personId: "p-bea", name: "Bea", role: "admin", createdAt: "2026-11-26T10:00:00.000Z" } } });
    }
    if (tool === "project_settings_set") {
      if (failSave !== undefined) {
        return Promise.resolve({ ok: false, error: { code: "failed", message: failSave } });
      }
      const change = (input as { landing?: { repo: string; how: "pull_requests" | "fleetd" } }).landing;
      if (change && landing) {
        landing = landing.map((entry) => (entry.repo === change.repo ? { ...entry, how: change.how } : entry));
      }
      return Promise.resolve({ ok: true, output: { settings: { ...SETTINGS, ...(landing ? { landing } : {}) } } });
    }
    return undefined;
  },
  settings: () => ({ ...SETTINGS, ...(landing === undefined ? {} : { landing }) }),
});

const choice = (row: Element, label: string): HTMLButtonElement => {
  const found = Array.from(row.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")).find((el) => el.textContent === label);
  if (!found) throw new Error(`Missing choice "${label}"`);
  return found;
};

it("hides the card completely when the server sends no landing field (older server)", async () => {
  landing = undefined;
  await page.render(projectSnapshot({}), "rules");
  expect(document.body.textContent).not.toContain("How changes land");
  expect(document.querySelector('[data-part="projects.landing"]')).toBeNull();
});

it("hides the card when landing is an empty list", async () => {
  landing = [];
  await page.render(projectSnapshot({}), "rules");
  expect(document.querySelector('[data-part="projects.landing"]')).toBeNull();
});

it("renders normal and greyed-out repo rows, saves changes, and opens cant.url", async () => {
  landing = [
    {
      repo: "acme/cloud",
      how: "pull_requests",
      canSet: true,
      notes: ["Your repo's check workflow runs on pull requests only. Add `push` to `.github/workflows/ci.yml` so checks run on fleetd's branches."],
      sharedWith: ["Ops"],
    },
    {
      repo: "acme/shop",
      how: "pull_requests",
      canSet: true,
      cant: {
        why: "rule_needs_pr",
        line: "GitHub's rules for main require a pull request. Allow fleetd's GitHub App to bypass that rule, or turn it off, to land without pull requests.",
        url: "https://github.com/acme/shop/settings/rules",
      },
    },
  ];
  await page.render(projectSnapshot({}), "rules");

  const section = document.querySelector('[data-part="projects.landing"]');
  expect(section).not.toBeNull();
  const cloudRow = document.querySelector('[data-landing-repo="acme/cloud"]');
  const shopRow = document.querySelector('[data-landing-repo="acme/shop"]');
  if (!cloudRow || !shopRow) throw new Error("Missing landing rows");

  // Normal row: starts on "Pull requests", shows server note (with inline code) and sharedWith line.
  expect(choice(cloudRow, "Pull requests").getAttribute("aria-pressed")).toBe("true");
  expect(cloudRow.textContent).toContain("Add push to .github/workflows/ci.yml");
  expect(cloudRow.querySelector("code")?.textContent).toBe("push");
  expect(cloudRow.textContent).toContain("Shared with Ops. Changing this changes it for them too.");

  // Switch acme/cloud to "In fleetd".
  await click(choice(cloudRow, "In fleetd"));
  expect(page.sets()).toEqual([{ machineId: "devbox", projectId: "p1", landing: { repo: "acme/cloud", how: "fleetd" } }]);
  expect(choice(cloudRow, "In fleetd").getAttribute("aria-pressed")).toBe("true");
  expect(cloudRow.textContent).toContain("Agents hand changes in here instead of opening pull requests. Review, checks and holds stay the same.");

  // Greyed-out row: "In fleetd" is disabled and cant.line + link show.
  const shopFleetd = choice(shopRow, "In fleetd");
  expect(shopFleetd.disabled).toBe(true);
  expect(shopRow.textContent).toContain("GitHub's rules for main require a pull request.");
  const linkBtn = Array.from(shopRow.querySelectorAll("button")).find((b) => b.textContent.includes("Open on GitHub"));
  if (!linkBtn) throw new Error("Missing Open on GitHub link");
  await click(linkBtn);
  expect(opened).toEqual(["https://github.com/acme/shop/settings/rules"]);
});

it("disables the row when canSet is false and falls back unknown how to pull_requests", async () => {
  landing = [
    {
      repo: "acme/billing",
      how: "future_mode",
      canSet: false,
    },
  ];
  await page.render(projectSnapshot({}), "rules");
  const row = document.querySelector('[data-landing-repo="acme/billing"]');
  if (!row) throw new Error("Missing billing row");
  expect(choice(row, "Pull requests").getAttribute("aria-pressed")).toBe("true");
  expect(choice(row, "Pull requests").disabled).toBe(true);
  expect(choice(row, "In fleetd").disabled).toBe(true);
});

it("rolls back selection and shows an alert when saving fails", async () => {
  landing = [{ repo: "acme/cloud", how: "pull_requests", canSet: true }];
  failSave = "Only a workspace admin can change how changes land.";
  await page.render(projectSnapshot({}), "rules");
  const row = document.querySelector('[data-landing-repo="acme/cloud"]');
  if (!row) throw new Error("Missing cloud row");

  act(() => {
    choice(row, "In fleetd").click();
  });
  await vi.waitFor(() => expect(row.textContent).toContain("Only a workspace admin can change how changes land."));
  expect(choice(row, "Pull requests").getAttribute("aria-pressed")).toBe("true");
});

it("keeps the setting out of settings search while hidden from people", () => {
  expect(searchSettings("How changes land").some((o) => o.key === "projects.landing")).toBe(false);
});
