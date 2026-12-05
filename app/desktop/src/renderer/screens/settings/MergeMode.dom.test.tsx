// @vitest-environment happy-dom
// Settings › Bot › How it merges over a fake hub: an older hub's silence reads "Test, then merge"; a pick saves
// mergeMode with project_settings_set and shows at once; a main that requires branches up to date says so in one line,
// with Turn off for an admin where fleetd may, and who to ask otherwise; a repo another bot shares says so, with its
// train's mode.
import { expect, it, vi } from "vitest";
import type { ProjectSettings as Settings } from "../../../shared/contracts";
import { button, click } from "../dom.test-util";
import { projectPage, projectSnapshot, SETTINGS } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const RULE = {
  repo: "acme/storefront",
  base: "main",
  line: "acme/storefront's main requires branches to be up to date, so PRs still land one at a time.",
  canTurnOff: true,
};
let upToDate: (typeof RULE)[] | undefined;
let shared: Settings["mergeShared"];
let admin: boolean;

const snapshot = (mergeMode: "test_first" | "verify_after" | undefined, cursor = 1) =>
  projectSnapshot({ merges: "fleetd", ...(mergeMode === undefined ? {} : { mergeMode }) }, cursor);

let refuse = false;
const page = projectPage({
  answer: (tool) => {
    if (tool === "project_settings_set" && refuse) {
      return Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only a person picks how a bot's PRs merge." } });
    }
    if (tool === "hub_info" && !admin) return Promise.resolve({ ok: true, output: { admin: false } });
    if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [], userServers: true } });
    return undefined;
  },
  settings: () => ({
    ...SETTINGS,
    mergeRules: { itself: ["docs", "tests"], person: ["migrations"] },
    ...(upToDate === undefined ? {} : { upToDate }),
    ...(shared === undefined ? {} : { mergeShared: shared }),
  }),
  before: () => {
    refuse = false;
    upToDate = undefined;
    shared = undefined;
    admin = true;
  },
});
const render = (mode: "test_first" | "verify_after" | undefined) => page.render(snapshot(mode));

const group = () => document.querySelector('[role="group"][aria-label="How it merges"]');
const pressed = () => [...(group()?.querySelectorAll("button") ?? [])].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent;
const find = (name: string) => [...document.querySelectorAll("button")].find((x) => x.textContent === name);
const sets = page.sets;

it("reads Test, then merge while the hub says nothing, saves a pick at once, and follows the hub", async () => {
  const next = await render(undefined);
  expect(pressed()).toBe("Test, then merge");
  await click(button("Merge, then verify"));
  expect(pressed()).toBe("Merge, then verify");
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", mergeMode: "verify_after" }]);
  await next(snapshot("verify_after", 2));
  expect(pressed()).toBe("Merge, then verify");
});

it("says in one line when main requires branches up to date, and an admin turns that one setting off", async () => {
  upToDate = [RULE];
  await render("verify_after");
  expect(document.body.textContent).toContain("so PRs still land one at a time");
  await click(button("Turn off"));
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", upToDateOff: "acme/storefront" }]);
});

it("says who to ask where fleetd can't turn it off, or the person isn't an admin", async () => {
  upToDate = [{ ...RULE, canTurnOff: false }];
  await render("verify_after");
  expect(find("Turn off")).toBeUndefined();
  expect(document.body.textContent).toContain('An admin of the repo turns off "Require branches to be up to date" on GitHub.');
  page.remount();
  upToDate = [RULE];
  admin = false;
  await render("verify_after");
  expect(find("Turn off")).toBeUndefined();
  expect(document.body.textContent).toContain("Ask a workspace admin to turn it off.");
});

it("shows no line while the bot tests, then merges", async () => {
  upToDate = [RULE];
  await render("test_first");
  expect(document.body.textContent).not.toContain("so PRs still land one at a time");
});

it("says why when the hub refuses, and shows the saved pick again", async () => {
  refuse = true;
  await render("test_first");
  await click(button("Merge, then verify"));
  expect(pressed()).toBe("Test, then merge");
  expect(document.body.textContent).toContain("Only a person picks how a bot's PRs merge.");
});

it("while another bot shares the repo, shows the train's mode and says a change goes for both", async () => {
  // The bot's own stored mode is from before; the repo's train goes by the shared one.
  shared = { bots: ["checkout"], mode: "verify_after" };
  await render("test_first");
  expect(pressed()).toBe("Merge, then verify");
  expect(document.body.textContent).toContain("Shared with checkout (same repo): a change here changes it there too.");
  await click(button("Test, then merge"));
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", mergeMode: "test_first" }]);
});
