// @vitest-environment happy-dom
// Skills, a member's and an admin's: a project's Agents page in Settings shows its own and repo skills, and names the hub-wide
// ones on a read-only line (with the way to Every project for an owner or admin only); Hub › Every project › Agents is
// where the hub-wide ones are installed, updated and removed, and a member never reaches it.
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { SkillSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { DetailHost } from "./ListDetail";
import { preloadSettingsTab, SettingsScreen } from "./SettingsScreen";
import { ProjectSkills } from "./Skills";
import { chooseFromAdd } from "./rowMenu.testing";
import { click, domRoot, settle } from "../dom.test-util";

beforeAll(() => preloadSettingsTab("hub.agents"));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-26T10:00:00.000Z";
const PIN = "4f2a9c1e7b3d5a8c0e6f1b2d4a7c9e0f3b5d8a1c";
const storefront = { machineId: "devbox", projectId: "storefront" };
const install = { source: "acme/agent-skills@pr-review", url: "https://github.com/acme/agent-skills.git", ref: "HEAD", commit: PIN, path: "skills/pr-review", installedAt: AT };
const GLOBAL: SkillSummary[] = [
  { name: "pr-review", origin: "global", description: "Review a pull request.", files: [], install },
  { name: "standup", origin: "global", description: "Write the daily standup.", files: [] },
];
const PROJECT: SkillSummary[] = [
  { name: "triage", origin: "repo_claude", description: "Sort new issues.", files: [], path: ".claude/skills/triage/SKILL.md" },
  { name: "checkout-qa", origin: "project", description: "Walk the checkout flow.", files: [], off: true, changed: { version: 2, author: "agent", by: "storefront", at: AT } },
];

const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [],
    projects: [
      { machineId: "devbox", projectId: "storefront", title: "storefront", workspaceRoot: "/home/w/src/storefront", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: AT },
    ],
  },
};

let calls: Array<{ tool: string; input: unknown }>;

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});
const dom = domRoot();

/** `page`: storefront's skills on Settings → Projects › Agents, or Hub › Every project › Agents. `admin`: what hub_info says of this app's person. */
const render = async (page: "settings" | "admin", admin: boolean) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      const project = (input as { projectRef?: unknown }).projectRef !== undefined;
      const output =
        tool === "hub_info"
          ? { version: "0.0.0", protocol: 1, busy: [], admin }
          : tool === "skills_list"
            ? { skills: project ? [...PROJECT, ...GLOBAL] : GLOBAL }
            : tool === "skill_get"
              ? { skill: GLOBAL[0], text: "---\nname: pr-review\n---\n" }
              : tool === "skill_install"
                ? { installed: [GLOBAL[0]], next: "" }
                : tool === "mcp_servers_get" || tool === "profiles_list"
                  ? undefined
                  : {};
      // Hub settings' other parts find a hub without them.
      return Promise.resolve(output === undefined ? { ok: false, error: { code: "not_found", message: `${tool} isn't faked` } } : { ok: true, output });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  if (page === "admin") window.location.hash = "#/settings/hub/tools";
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          {page === "admin" ? <SettingsScreen /> : <DetailHost><ProjectSkills scope={{ kind: "project", ref: storefront }} /></DetailHost>}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener(snapshot);
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
};
const sent = (tool: string) => calls.filter((c) => c.tool === tool).map((c) => c.input);

it.each([
  ["admin", "pr-review", "Bot defaults"],
  ["settings", "checkout-qa", "Instructions & memory"],
] as const)("opens a skill on its own page from %s and returns to the same row", async (page, name, backTo) => {
  await render(page, page === "admin");
  const row = document.querySelector<HTMLButtonElement>(`[role="listitem"][aria-label="${name}"] button`);
  if (!row) throw new Error(`Missing skill ${name}`);
  await act(async () => row.focus());
  await click(row);
  expect(row.closest("[hidden]")).not.toBeNull();
  const editor = document.querySelector(`[aria-label="Skill ${name}"] textarea`);
  expect(editor?.closest("[hidden]")).toBeNull();
  const back = document.querySelector<HTMLButtonElement>(`button[aria-label="Back to ${backTo}"]`);
  if (!back) throw new Error(`Missing Back to ${backTo}`);
  await click(back);
  expect(editor?.isConnected).toBe(false);
  expect(row.closest("[hidden]")).toBeNull();
  expect(document.activeElement).toBe(row);
});

it("writes a member's install into the bot, never hub-wide", async () => {
  await render("settings", false);
  await chooseFromAdd("Add a skill", "Install from a source…");
  const source = document.querySelector<HTMLInputElement>("input[placeholder='vercel-labs/agent-skills']");
  if (source === null) throw new Error("no source field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(source, "acme/agent-skills");
    source.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Install") as HTMLElement);
  expect(sent("skill_install")).toEqual([{ scope: "project", projectRef: storefront, source: "acme/agent-skills" }]);
});

it("keeps the skills every bot gets from a member, and reads none of it", async () => {
  // Every bot's old address lands on All bots, whose foot a member never sees.
  await render("admin", false);
  expect(document.querySelector("[data-screen='settings.projects.list']")).not.toBeNull();
  expect(document.querySelector("[data-screen='settings.hub.tools']")).toBeNull();
  expect(sent("skills_list")).toEqual([]);
  expect(document.querySelector("button[aria-label='Add a skill']")).toBeNull();
});
